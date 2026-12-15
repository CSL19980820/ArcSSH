import React, { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  Archive,
  ArrowLeftRight,
  ClipboardPaste,
  Code2,
  Copy,
  CopyPlus,
  Download,
  Edit3,
  ExternalLink,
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
import {
  ARC_FLOATING_MENU_ATTR,
  FloatingContextSubMenu,
  useSubmenuController,
  type MenuAnchorRect
} from '@/components/ui/hover-menu'
import { isMacOS, modKeyLabel } from '@/lib/platform'
import { cn } from '@/lib/utils'
import type { SftpEntry } from '@/types/arcssh'
import type { DetectedEditor } from '@/components/sftp/sftpApi'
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
  source?: 'context' | 'hover' | 'click'
  anchorRect?: MenuAnchorRect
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
  'flex h-7 w-full cursor-pointer items-center gap-2 rounded-md px-2 text-left text-base text-popover-foreground outline-none select-none transition-[color,background-color,transform] duration-115 active:scale-[0.985] hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent focus-visible:text-accent-foreground disabled:cursor-not-allowed disabled:opacity-45 [&_svg]:size-3.5 [&_svg]:shrink-0 [&_svg]:text-muted-foreground'
const DANGER_ITEM_CLS =
  'flex h-7 w-full cursor-pointer items-center gap-2 rounded-md px-2 text-left text-base text-danger outline-none select-none transition-[color,background-color,transform] duration-115 active:scale-[0.985] hover:bg-[var(--status-danger-bg)] focus-visible:bg-[var(--status-danger-bg)] [&_svg]:size-3.5 [&_svg]:shrink-0 [&_svg]:text-danger'

export interface SftpContextMenuProps {
  menu: ContextMenuState | null
  currentDir: string
  selectedEntries: SftpEntry[]
  selectedPaths: Set<string>
  relayAction?: SftpRelayAction
  detectedEditors?: DetectedEditor[]
  onClose: () => void
  onMenuPointerEnter?: () => void
  onMenuPointerLeave?: () => void
  onOpenFile: (entry: SftpEntry) => void
  onOpenLargeFile?: (entry: SftpEntry) => void
  onOpenDir: (dirPath: string) => void
  onOpenExternal?: (entry: SftpEntry) => void
  onOpenInIDE?: (remotePath: string, editorId: string, isDir: boolean) => void
  onDownload: (entries: SftpEntry[]) => void
  onPackedDownload?: (entries: SftpEntry[]) => void
  onCopyPaths: (paths: string[]) => void
  onRename: (entry: SftpEntry) => void
  onDuplicate?: (entry: SftpEntry) => void
  onMoveTo?: (entry: SftpEntry) => void
  onPasteUpload?: (dirPath: string) => void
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
  const {
    menu,
    currentDir,
    selectedEntries,
    selectedPaths,
    relayAction,
    onClose,
    onMenuPointerEnter,
    onMenuPointerLeave
  } = props
  const menuRef = useRef<HTMLDivElement | null>(null)
  const [layout, setLayout] = useState<{ left: number; top: number; flippedUp: boolean; ready: boolean }>({
    left: -9999,
    top: -9999,
    flippedUp: false,
    ready: false
  })
  const submenu = useSubmenuController()

  useEffect(() => {
    submenu.resetSubmenu()
  }, [menu, submenu.resetSubmenu])

  useLayoutEffect(() => {
    if (!menu || !menuRef.current) {
      setLayout((prev) =>
        !prev.ready && prev.left === -9999
          ? prev
          : { left: -9999, top: -9999, flippedUp: false, ready: false }
      )
      return
    }
    const rect = menuRef.current.getBoundingClientRect()
    const pad = 8

    if (menu.anchorRect) {
      const a = menu.anchorRect
      const left = Math.max(pad, Math.min(a.right - rect.width, window.innerWidth - rect.width - pad))
      const fitsBelow = a.bottom + 4 + rect.height + pad <= window.innerHeight
      const fitsAbove = a.top - 4 - rect.height >= pad
      const flippedUp = !fitsBelow && fitsAbove
      const top = flippedUp
        ? Math.max(pad, a.top - 4 - rect.height)
        : Math.max(pad, Math.min(a.bottom + 4, window.innerHeight - rect.height - pad))
      setLayout({ left, top, flippedUp, ready: true })
      return
    }

    setLayout({
      left: Math.max(pad, Math.min(menu.x, window.innerWidth - rect.width - pad)),
      top: Math.max(pad, Math.min(menu.y, window.innerHeight - rect.height - pad)),
      flippedUp: false,
      ready: true
    })
  }, [menu])

  useEffect(() => {
    if (!menu) return
    const onPointerDown = (e: PointerEvent) => {
      const targetEl = e.target instanceof Element ? e.target : null
      if (targetEl?.closest(`[${ARC_FLOATING_MENU_ATTR}="true"]`)) return
      if (targetEl?.closest('[data-sftp-context-menu="true"]')) return
      const triggerEl = targetEl?.closest('[data-sftp-menu-trigger]')
      if (triggerEl && menu.entry && triggerEl.getAttribute('data-sftp-menu-trigger') === menu.entry.path) {
        return
      }
      if (menuRef.current && menuRef.current.contains(e.target as Node)) return
      onClose()
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    const onScroll = (e: Event) => {
      if (menu.source !== 'hover') return
      const targetEl = e.target instanceof Element ? e.target : null
      if (targetEl?.closest(`[${ARC_FLOATING_MENU_ATTR}="true"]`)) return
      onClose()
    }
    window.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('resize', onClose)
    window.addEventListener('scroll', onScroll, true)
    window.addEventListener('blur', onClose)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('resize', onClose)
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('blur', onClose)
    }
  }, [menu, onClose])

  if (!menu) return null

  const target = menu.entry
  const isMulti = Boolean(target && selectedPaths.size > 1 && selectedPaths.has(target.path))
  const installedEditors = (props.detectedEditors ?? []).filter((e) => e.installed)
  const pasteShortcut = isMacOS() ? `${modKeyLabel()}V` : `${modKeyLabel()}+V`
  const run = (fn: () => void) => {
    onClose()
    fn()
  }

  const renderItem = (item: MenuItemSpec, insideSub = false) => (
    <button
      key={item.id}
      type="button"
      role="menuitem"
      title={item.label}
      disabled={item.disabled}
      onPointerEnter={!insideSub ? submenu.handleItemPointerEnter : undefined}
      className={item.danger ? DANGER_ITEM_CLS : MENU_ITEM_CLS}
      onClick={() => run(item.onClick)}
    >
      {item.icon}
      <span className="min-w-0 flex-1 truncate">{item.label}</span>
      {item.shortcut && (
        <span
          className={cn(
            'ml-auto shrink-0 pl-3 font-mono text-xs',
            item.danger ? 'text-danger/70' : 'text-subtle-foreground'
          )}
        >
          {item.shortcut}
        </span>
      )}
    </button>
  )

  const renderSub = (sub: SubMenuSpec) => (
    <FloatingContextSubMenu
      key={sub.id}
      icon={sub.icon}
      label={sub.label}
      open={submenu.activeSubId === sub.id}
      onOpen={() => submenu.openSubmenuImmediate(sub.id)}
      onClose={() => submenu.closeSubmenuById(sub.id)}
      onTriggerPointerEnter={(e) => submenu.handleSubTriggerPointerEnter(sub.id, e)}
      onMenuPointerEnter={onMenuPointerEnter}
      onMenuPointerLeave={onMenuPointerLeave}
      onAnchorPointerMove={(pt) => submenu.handleTriggerPointerMove(sub.id, pt)}
      onSubmenuRectChange={submenu.handleSubmenuRectChange}
      onPanelPointerEnter={submenu.handleSubPanelPointerEnter}
    >
      {sub.items.map((subItem) => renderItem(subItem, true))}
    </FloatingContextSubMenu>
  )

  const sep = <div className="my-1 h-px bg-line-subtle" />
  const uploadTargetDir = target?.isDir ? target.path : currentDir
  const newTargetEntry = target?.isDir ? target : null
  const terminalTargetDir = target
    ? target.isDir
      ? target.rawPath ?? target.path
      : parentDir(target.path)
    : currentDir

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
      },
      ...(props.onPasteUpload
        ? [
            {
              id: 'up-paste',
              icon: <ClipboardPaste />,
              label: '粘贴剪贴板文件上传',
              shortcut: pasteShortcut,
              onClick: () => props.onPasteUpload!(uploadTargetDir)
            }
          ]
        : [])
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
        onClick: () => props.onInsertPath(target ? (target.rawPath ?? target.path) : currentDir)
      }
    ]
  }

  const buildIdeSub = (remotePath: string, isDir: boolean): SubMenuSpec | null => {
    if (!props.onOpenInIDE || installedEditors.length === 0) return null
    return {
      id: 'open-ide',
      icon: <Code2 />,
      label: isDir ? '用本机 IDE 打开目录' : '用本机 IDE 打开文件',
      items: installedEditors.map((ed) => ({
        id: `ide-${ed.id}`,
        icon: <Code2 />,
        label: ed.name,
        onClick: () => props.onOpenInIDE!(remotePath, ed.id, isDir)
      }))
    }
  }

  const singleIdeSub = target
    ? buildIdeSub(target.rawPath ?? target.path, target.isDir)
    : buildIdeSub(currentDir, true)
  const showHoverBridge = menu.source === 'hover' && Boolean(menu.anchorRect) && layout.ready

  return createPortal(
    <div
      {...{ [ARC_FLOATING_MENU_ATTR]: 'true' }}
      data-sftp-context-menu="true"
      style={{
        left: layout.left,
        top: layout.top,
        visibility: layout.ready ? 'visible' : 'hidden'
      }}
      onPointerEnter={(e) => {
        if (e.pointerType !== 'mouse') return
        onMenuPointerEnter?.()
      }}
      onPointerLeave={(e) => {
        if (e.pointerType !== 'mouse') return
        onMenuPointerLeave?.()
      }}
      onPointerMove={(e) => {
        if (e.pointerType !== 'mouse') return
        submenu.handleMenuPointerMove({ x: e.clientX, y: e.clientY })
      }}
      onContextMenu={(e) => e.preventDefault()}
      className="fixed z-50 overflow-visible"
    >
      {showHoverBridge && (
        <div
          aria-hidden="true"
          className={cn('absolute inset-x-0 h-2', layout.flippedUp ? '-bottom-2' : '-top-2')}
        />
      )}
      <div
        ref={menuRef}
        role="menu"
        data-state={layout.ready ? 'open' : undefined}
        className="max-h-[calc(100vh-16px)] min-w-52 max-w-64 overflow-y-auto rounded-lg p-1 text-popover-foreground shadow-[var(--shadow-popover)] arc-glass-popover arc-popover-anim"
      >
      {isMulti ? (
        <>
          {renderItem({
            id: 'multi-dl',
            icon: <Download />,
            label: `下载选中 (${selectedEntries.length})`,
            onClick: () => props.onDownload(selectedEntries)
          })}
          {props.onPackedDownload &&
            renderItem({
              id: 'multi-packed-dl',
              icon: <PackageOpen />,
              label: `流式打包下载 (${selectedEntries.length})`,
              onClick: () => props.onPackedDownload!(selectedEntries)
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
                label: `压缩为 .tar.gz / .zip (${selectedEntries.length})`,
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
          {singleIdeSub && renderSub(singleIdeSub)}
          {renderItem({
            id: 'dl-one',
            icon: <Download />,
            label: target.isDir ? '下载文件夹' : '下载文件',
            onClick: () => props.onDownload([target])
          })}
          {target.isDir &&
            props.onPackedDownload &&
            renderItem({
              id: 'packed-dl-one',
              icon: <PackageOpen />,
              label: '流式打包下载',
              onClick: () => props.onPackedDownload!([target])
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
          {props.onDuplicate &&
            renderItem({
              id: 'dup-one',
              icon: <CopyPlus />,
              label: '同目录复制副本',
              onClick: () => props.onDuplicate!(target)
            })}
          {props.onMoveTo &&
            renderItem({
              id: 'move-one',
              icon: <FolderInput />,
              label: '移动到...',
              onClick: () => props.onMoveTo!(target)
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
                  label: '内置编辑器',
                  onClick: () => props.onOpenFile(target)
                },
                ...(props.onOpenLargeFile
                  ? [
                      {
                        id: 'sub-large-viewer',
                        icon: <ScrollText />,
                        label: '大文件极速阅读器',
                        onClick: () => props.onOpenLargeFile!(target)
                      }
                    ]
                  : []),
                ...(props.onOpenExternal
                  ? [
                      {
                        id: 'sub-ext',
                        icon: <ExternalLink />,
                        label: '外部程序打开',
                        onClick: () => props.onOpenExternal!(target)
                      }
                    ]
                  : []),
                {
                  id: 'sub-tail',
                  icon: <ScrollText />,
                  label: '终端 tail -f 追踪',
                  onClick: () => props.onTailFile(target.rawPath ?? target.path)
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
                label: '压缩为 .tar.gz / .zip',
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
          {singleIdeSub && renderSub(singleIdeSub)}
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
      </div>
    </div>,
    document.body
  )
}
