import { type CSSProperties, useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import {
  ArrowLeftRight,
  ChevronDown,
  ChevronRight,
  Copy,
  CornerLeftUp,
  Crosshair,
  Download,
  Edit3,
  Eye,
  EyeOff,
  File,
  FileCode2,
  FilePlus,
  Folder,
  FolderOpen,
  FolderPlus,
  FolderTree,
  List,
  Pencil,
  RefreshCw,
  Search,
  Send,
  Shield,
  Terminal,
  Trash2,
  Upload,
  X
} from 'lucide-react'
import { backendApi, isWailsRuntime } from '@/api/backend'
import {
  ARCSSH_REMOTE_DRAG_MIME,
  quoteShellPath,
  type RemoteDragPayload
} from '@/lib/remoteDrag'
import { cn } from '@/lib/utils'
import { sendCommandToShell, useSessionsStore } from '@/stores/sessionsStore'
import type { SftpEntry } from '@/types/arcssh'
import { FileEditModal } from '@/components/sftp/FileEditModal'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger
} from '@/components/ui/context-menu'
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Progress } from '@/components/ui/progress'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'

interface TreeNode {
  entry: SftpEntry
  depth: number
  expanded: boolean
}

function joinRemote(dir: string, name: string): string {
  if (!dir || dir === '/') return `/${name}`
  return `${dir.replace(/\/+$/, '')}/${name}`
}

function parentDir(path: string): string {
  if (!path || path === '/') return '/'
  const trimmed = path.replace(/\/+$/, '')
  const idx = trimmed.lastIndexOf('/')
  return idx <= 0 ? '/' : trimmed.slice(0, idx)
}

function fmtSize(size: number): string {
  if (size < 1024) return `${size}B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)}K`
  if (size < 1024 * 1024 * 1024) return `${(size / (1024 * 1024)).toFixed(1)}M`
  return `${(size / (1024 * 1024 * 1024)).toFixed(1)}G`
}

function fmtRate(bps?: number): string {
  if (!bps || bps <= 0) return ''
  if (bps >= 1024 * 1024) return `${(bps / (1024 * 1024)).toFixed(1)} MB/s`
  if (bps >= 1024) return `${(bps / 1024).toFixed(1)} KB/s`
  return `${bps} B/s`
}

export interface SftpRelayAction {
  label: string
  contextLabel: string
  disabled?: boolean
  onRelay: (entry: SftpEntry) => void
}

export function SftpPane({
  sessionId,
  initialDir,
  relayAction,
  onDirChange,
  onClosePane
}: {
  sessionId: string
  initialDir: string
  relayAction?: SftpRelayAction
  onDirChange?: (dir: string) => void
  onClosePane?: () => void
}) {
  const togglePane = useSessionsStore((s) => s.togglePane)
  const transfers = useSessionsStore((s) => s.transfersBySession[sessionId])
  const activeShellId = useSessionsStore((s) => s.activeShellBySession[sessionId])
  const targetDirNav = useSessionsStore((s) => s.targetDirBySession[sessionId])

  const [viewMode, setViewMode] = useState<'tree' | 'list'>('tree')
  const [currentDir, setCurrentDir] = useState(initialDir || '/')
  const [editingPath, setEditingPath] = useState(false)
  const [pathInput, setPathInput] = useState('')
  const [showHidden, setShowHidden] = useState(false)
  const [filterOpen, setFilterOpen] = useState(false)
  const [filterText, setFilterText] = useState('')
  const [loading, setLoading] = useState(false)
  const [dragOver, setDragOver] = useState(false)
  const [dropHoverDir, setDropHoverDir] = useState<string | null>(null)
  const [selectedPath, setSelectedPath] = useState<string | null>(null)

  const [dirChildren, setDirChildren] = useState<Record<string, SftpEntry[]>>({})
  const [expandedPaths, setExpandedPaths] = useState<Record<string, boolean>>({})

  const [promptOpen, setPromptOpen] = useState(false)
  const [promptMode, setPromptMode] = useState<'mkdir' | 'mkfile' | 'rename' | 'chmod'>('mkdir')
  const [promptValue, setPromptValue] = useState('')
  const [promptTarget, setPromptTarget] = useState<SftpEntry | null>(null)

  const [deleteTarget, setDeleteTarget] = useState<SftpEntry | null>(null)
  const [overwriteConfirm, setOverwriteConfirm] = useState<{
    srcSessionId: string
    srcPath: string
    dstPath: string
    name: string
  } | null>(null)

  const [editorOpen, setEditorOpen] = useState(false)
  const [editorPath, setEditorPath] = useState('')

  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const uploadDirRef = useRef<string>(initialDir || '/')
  const doneTransferRef = useRef<Set<string>>(new Set())

  const loadDir = async (targetPath: string, hidden = showHidden) => {
    const target = targetPath || '/'
    setLoading(true)
    try {
      const entries = await backendApi.sftpList(sessionId, target, hidden)
      setDirChildren((prev) => ({ ...prev, [target]: entries ?? [] }))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }

  const navigateTo = async (targetPath: string) => {
    const normalized = targetPath.trim() || '/'
    setCurrentDir(normalized)
    onDirChange?.(normalized)
    setExpandedPaths({})
    await loadDir(normalized)
  }

  useEffect(() => {
    const startDir = targetDirNav?.path || initialDir || '/'
    void navigateTo(startDir)
  }, [sessionId])

  useEffect(() => {
    if (targetDirNav?.path) {
      void navigateTo(targetDirNav.path)
    }
  }, [targetDirNav?.nonce])

  useEffect(() => {
    onDirChange?.(currentDir)
  }, [currentDir])

  useEffect(() => {
    if (!transfers) return
    for (const tr of transfers) {
      if (tr.status !== 'done' || doneTransferRef.current.has(tr.transferId)) continue
      const isRelayDest = tr.direction === 'relay' && tr.dstSessionId === sessionId
      const isUploadDest = tr.direction === 'upload' && tr.sessionId === sessionId
      if (isRelayDest || isUploadDest) {
        doneTransferRef.current.add(tr.transferId)
        void loadDir(currentDir)
        const dstDir = parentDir(tr.remotePath)
        if (dstDir && dstDir !== currentDir && expandedPaths[dstDir]) {
          void loadDir(dstDir)
        }
      }
    }
  }, [transfers, sessionId, currentDir, expandedPaths])

  useEffect(() => {
    const handler = (ev: Event) => {
      const detail = (ev as CustomEvent<{ sessionId?: string; targetDir?: string }>).detail
      if (!detail || detail.sessionId !== sessionId) return
      void loadDir(currentDir)
      if (detail.targetDir && detail.targetDir !== currentDir) {
        void loadDir(detail.targetDir)
      }
    }
    window.addEventListener('arcssh:sftp-refresh', handler)
    return () => window.removeEventListener('arcssh:sftp-refresh', handler)
  }, [sessionId, currentDir, showHidden])

  useEffect(() => {
    void loadDir(currentDir, showHidden)
  }, [showHidden])

  const pathSegments = useMemo(() => {
    const clean = currentDir === '/' ? '' : currentDir.replace(/\/+$/, '')
    if (!clean) return []
    const parts = clean.split('/').filter(Boolean)
    return parts.map((name, idx) => ({
      name,
      path: '/' + parts.slice(0, idx + 1).join('/')
    }))
  }, [currentDir])

  const listEntries = useMemo(() => {
    const items = dirChildren[currentDir] ?? []
    const q = filterText.trim().toLowerCase()
    return q ? items.filter((e) => e.name.toLowerCase().includes(q)) : items
  }, [dirChildren, currentDir, filterText])

  const flatTreeNodes = useMemo<TreeNode[]>(() => {
    const q = filterText.trim().toLowerCase()
    const out: TreeNode[] = []
    const walk = (parentPath: string, depth: number) => {
      const items = dirChildren[parentPath] ?? []
      for (const item of items) {
        if (q && !item.name.toLowerCase().includes(q) && !item.isDir) continue
        const expanded = Boolean(expandedPaths[item.path])
        out.push({ entry: item, depth, expanded })
        if (item.isDir && expanded) {
          walk(item.path, depth + 1)
        }
      }
    }
    walk(currentDir, 0)
    return out
  }, [dirChildren, currentDir, expandedPaths, filterText])

  const findEntryByPath = (p: string | null): SftpEntry | null => {
    if (!p) return null
    for (const list of Object.values(dirChildren)) {
      const found = list.find((e) => e.path === p)
      if (found) return found
    }
    return null
  }

  const toggleTreeDir = async (entry: SftpEntry) => {
    setSelectedPath(entry.path)
    if (!entry.isDir) return
    const next = !expandedPaths[entry.path]
    setExpandedPaths((prev) => ({ ...prev, [entry.path]: next }))
    if (next) {
      try {
        const children = await backendApi.sftpList(sessionId, entry.path, showHidden)
        setDirChildren((prev) => ({ ...prev, [entry.path]: children ?? [] }))
      } catch (err) {
        setExpandedPaths((prev) => ({ ...prev, [entry.path]: false }))
        toast.error(err instanceof Error ? err.message : String(err))
      }
    }
  }

  const openEntry = (entry: SftpEntry) => {
    setSelectedPath(entry.path)
    if (entry.isDir) {
      void navigateTo(entry.path)
    } else {
      setEditorPath(entry.path)
      setEditorOpen(true)
    }
  }

  const syncFromTerminalCwd = async () => {
    try {
      const cwd = await backendApi.getShellCwd(sessionId, activeShellId || '')
      if (cwd) await navigateTo(cwd)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const openPrompt = (mode: 'mkdir' | 'mkfile' | 'rename' | 'chmod', target: SftpEntry | null) => {
    setPromptMode(mode)
    setPromptTarget(target)
    if (mode === 'mkdir' || mode === 'mkfile') setPromptValue('')
    else if (mode === 'rename' && target) setPromptValue(target.name)
    else if (mode === 'chmod' && target) setPromptValue(target.permOctal || '0644')
    setPromptOpen(true)
  }

  const submitPrompt = async () => {
    const val = promptValue.trim()
    if (!val) {
      toast.warning('输入不能为空')
      return
    }
    const baseDir = promptTarget?.isDir ? promptTarget.path : currentDir
    try {
      if (promptMode === 'mkdir') {
        await backendApi.sftpMkdir(sessionId, joinRemote(baseDir, val))
      } else if (promptMode === 'mkfile') {
        await backendApi.sftpCreateFile(sessionId, joinRemote(baseDir, val))
      } else if (promptMode === 'rename' && promptTarget) {
        await backendApi.sftpRename(
          sessionId,
          promptTarget.path,
          joinRemote(parentDir(promptTarget.path), val)
        )
      } else if (promptMode === 'chmod' && promptTarget) {
        await backendApi.sftpChmod(sessionId, promptTarget.path, val)
      }
      setPromptOpen(false)
      await loadDir(currentDir)
      if (promptTarget?.isDir && promptMode !== 'rename') {
        await loadDir(promptTarget.path)
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const executeDelete = async () => {
    if (!deleteTarget) return
    try {
      await backendApi.sftpDelete(sessionId, deleteTarget.path)
      toast.success(`已删除 ${deleteTarget.name}`)
      await loadDir(parentDir(deleteTarget.path))
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setDeleteTarget(null)
    }
  }

  const triggerUpload = async (targetDir = currentDir) => {
    if (isWailsRuntime()) {
      try {
        await backendApi.sftpUploadDialog(sessionId, targetDir)
        await loadDir(targetDir)
        if (targetDir !== currentDir) await loadDir(currentDir)
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err))
      }
    } else {
      uploadDirRef.current = targetDir
      fileInputRef.current?.click()
    }
  }

  const uploadBrowserFiles = async (files: FileList | null, targetDir: string) => {
    if (!files || files.length === 0) return
    for (const file of Array.from(files)) {
      const buf = await file.arrayBuffer()
      const bytes = new Uint8Array(buf)
      let bin = ''
      for (let i = 0; i < bytes.length; i += 0x8000) {
        bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
      }
      try {
        await backendApi.sftpUploadBytes(sessionId, joinRemote(targetDir, file.name), btoa(bin))
        toast.success(`已上传 ${file.name} 到 ${targetDir}`)
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err))
      }
    }
    if (fileInputRef.current) fileInputRef.current.value = ''
    await loadDir(targetDir)
    if (targetDir !== currentDir) await loadDir(currentDir)
  }

  const handleRelayDrop = async (payload: RemoteDragPayload, targetDir: string) => {
    if (!payload.path || payload.sessionId === sessionId) return
    const dstPath = joinRemote(targetDir, payload.name || payload.path.split('/').pop() || 'file')
    try {
      await backendApi.sftpRelayTransfer(payload.sessionId, payload.path, sessionId, dstPath)
      toast.success(`已发起跨机直传：${payload.name} → ${dstPath}`)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (msg.toLowerCase().includes('already exists')) {
        setOverwriteConfirm({
          srcSessionId: payload.sessionId,
          srcPath: payload.path,
          dstPath,
          name: payload.name
        })
      } else {
        toast.error(msg)
      }
    }
  }

  const handlePaneDrop = async (e: React.DragEvent, targetDir: string) => {
    e.preventDefault()
    e.stopPropagation()
    setDragOver(false)
    setDropHoverDir(null)

    if (e.dataTransfer?.types.includes(ARCSSH_REMOTE_DRAG_MIME)) {
      const raw = e.dataTransfer.getData(ARCSSH_REMOTE_DRAG_MIME)
      if (raw) {
        try {
          const payload = JSON.parse(raw) as RemoteDragPayload
          await handleRelayDrop(payload, targetDir)
        } catch {
          // Ignore malformed internal drag payload
        }
      }
      return
    }

    if (e.dataTransfer?.files && e.dataTransfer.files.length > 0) {
      await uploadBrowserFiles(e.dataTransfer.files, targetDir)
    }
  }

  const triggerDownload = async (entry = findEntryByPath(selectedPath)) => {
    if (!entry || entry.isDir) {
      toast.info('请选择一个远程文件下载')
      return
    }
    try {
      await backendApi.sftpDownloadDialog(sessionId, entry.path)
      toast.success(`已开始下载 ${entry.name}`)
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const insertPathToTerminal = (remotePath: string) => {
    const snippet = `${quoteShellPath(remotePath)} `
    if (!activeShellId || !sendCommandToShell(activeShellId, snippet)) {
      toast.warning('当前没有活动的终端标签页')
      return
    }
    toast.success('已插入路径到终端')
  }

  const cdInTerminal = (dirPath: string) => {
    const escaped = `'${dirPath.replace(/'/g, `'\\''`)}'`
    if (!activeShellId || !sendCommandToShell(activeShellId, `cd ${escaped}\n`)) {
      toast.warning('当前没有活动的终端标签页')
    }
  }

  const activeTransfers = (transfers ?? []).slice(0, 4)

  const renderEntryRow = (entry: SftpEntry, depth = 0, expanded = false) => {
    const isDropHovered = entry.isDir && dropHoverDir === entry.path
    return (
      <ContextMenu key={entry.path}>
        <ContextMenuTrigger asChild>
          <div
            draggable
            style={{ paddingLeft: `${viewMode === 'tree' ? 8 + depth * 14 : 10}px` }}
            data-sftp-drop-session={entry.isDir ? sessionId : undefined}
            data-sftp-drop-dir={entry.isDir ? entry.path : undefined}
            onDragStart={(e) => {
              const payload: RemoteDragPayload = {
                sessionId,
                path: entry.path,
                name: entry.name,
                isDir: entry.isDir
              }
              e.dataTransfer.setData(ARCSSH_REMOTE_DRAG_MIME, JSON.stringify(payload))
              e.dataTransfer.setData('text/plain', entry.path)
              e.dataTransfer.effectAllowed = 'copy'
            }}
            onDragOver={(e) => {
              if (!entry.isDir) return
              if (
                !e.dataTransfer?.types.includes('Files') &&
                !e.dataTransfer?.types.includes(ARCSSH_REMOTE_DRAG_MIME)
              ) {
                return
              }
              e.preventDefault()
              e.stopPropagation()
              setDragOver(true)
              if (dropHoverDir !== entry.path) setDropHoverDir(entry.path)
            }}
            onDragLeave={(e) => {
              if (!entry.isDir) return
              e.stopPropagation()
              if (dropHoverDir === entry.path) setDropHoverDir(null)
            }}
            onDrop={(e) => {
              if (!entry.isDir) return
              void handlePaneDrop(e, entry.path)
            }}
            onClick={() =>
              viewMode === 'tree' ? void toggleTreeDir(entry) : setSelectedPath(entry.path)
            }
            onDoubleClick={() => openEntry(entry)}
            className={cn(
              'flex h-6.5 cursor-pointer items-center gap-1.5 pr-2.5 text-xs whitespace-nowrap transition-colors',
              isDropHovered
                ? 'bg-primary/20 ring-1 ring-inset ring-primary/60 text-foreground'
                : selectedPath === entry.path
                  ? 'bg-primary/15 text-foreground'
                  : 'text-foreground/85 hover:bg-accent/60'
            )}
          >
            {viewMode === 'tree' && (
              <span className="flex w-3.5 shrink-0 items-center justify-center text-muted-foreground">
                {entry.isDir ? (
                  expanded ? (
                    <ChevronDown className="size-3.5" />
                  ) : (
                    <ChevronRight className="size-3.5" />
                  )
                ) : null}
              </span>
            )}
            {entry.isDir ? (
              expanded ? (
                <FolderOpen className="size-3.5 shrink-0 text-amber-500 dark:text-amber-400" />
              ) : (
                <Folder className="size-3.5 shrink-0 text-amber-500 dark:text-amber-400" />
              )
            ) : (
              <File className="size-3.5 shrink-0 text-muted-foreground" />
            )}
            <span className="truncate">{entry.name}</span>
            {isDropHovered ? (
              <span className="ml-auto rounded bg-primary px-1.5 py-0.2 text-[10px] font-medium text-primary-foreground">
                上传至此目录
              </span>
            ) : entry.isSymlink && entry.linkTarget ? (
              <span className="truncate text-[11px] text-muted-foreground">
                → {entry.linkTarget}
              </span>
            ) : !entry.isDir ? (
              <span className="ml-auto flex items-center gap-2 text-[11px] text-muted-foreground tabular-nums">
                {viewMode === 'list' && <span className="font-mono opacity-75">{entry.permOctal}</span>}
                <span>{fmtSize(entry.size)}</span>
              </span>
            ) : viewMode === 'list' ? (
              <span className="ml-auto font-mono text-[11px] text-muted-foreground opacity-75">
                {entry.permOctal}
              </span>
            ) : null}
          </div>
        </ContextMenuTrigger>

        <ContextMenuContent className="w-52">
          {relayAction && (
            <>
              <ContextMenuItem
                disabled={relayAction.disabled}
                onClick={() => relayAction.onRelay(entry)}
              >
                <ArrowLeftRight />
                <span>{relayAction.contextLabel}</span>
              </ContextMenuItem>
              <ContextMenuSeparator />
            </>
          )}
          {!entry.isDir ? (
            <>
              <ContextMenuItem
                onClick={() => {
                  setEditorPath(entry.path)
                  setEditorOpen(true)
                }}
              >
                <FileCode2 />
                <span>在线编辑文件</span>
              </ContextMenuItem>
              <ContextMenuItem onClick={() => void triggerDownload(entry)}>
                <Download />
                <span>下载文件</span>
              </ContextMenuItem>
            </>
          ) : (
            <>
              <ContextMenuItem onClick={() => void navigateTo(entry.path)}>
                <FolderOpen />
                <span>打开目录</span>
              </ContextMenuItem>
              <ContextMenuItem onClick={() => void triggerUpload(entry.path)}>
                <Upload />
                <span>上传到此目录</span>
              </ContextMenuItem>
              <ContextMenuItem onClick={() => cdInTerminal(entry.path)}>
                <Terminal />
                <span>在终端中 cd 到此处</span>
              </ContextMenuItem>
            </>
          )}
          <ContextMenuItem onClick={() => insertPathToTerminal(entry.path)}>
            <Send />
            <span>插入路径到终端</span>
          </ContextMenuItem>
          <ContextMenuSeparator />
          <ContextMenuItem onClick={() => openPrompt('rename', entry)}>
            <Edit3 />
            <span>重命名</span>
          </ContextMenuItem>
          <ContextMenuItem onClick={() => openPrompt('chmod', entry)}>
            <Shield />
            <span>修改权限</span>
          </ContextMenuItem>
          <ContextMenuItem
            onClick={() => {
              void navigator.clipboard.writeText(entry.path)
              toast.success('已复制路径')
            }}
          >
            <Copy />
            <span>复制路径</span>
          </ContextMenuItem>
          <ContextMenuItem onClick={() => openPrompt('mkdir', entry.isDir ? entry : null)}>
            <FolderPlus />
            <span>新建文件夹</span>
          </ContextMenuItem>
          <ContextMenuItem onClick={() => openPrompt('mkfile', entry.isDir ? entry : null)}>
            <FilePlus />
            <span>新建文件</span>
          </ContextMenuItem>
          <ContextMenuSeparator />
          <ContextMenuItem variant="destructive" onClick={() => setDeleteTarget(entry)}>
            <Trash2 />
            <span>删除</span>
          </ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
    )
  }

  return (
    <div
      style={{ '--wails-drop-target': 'drop' } as CSSProperties}
      data-sftp-drop-session={sessionId}
      data-sftp-drop-dir={currentDir}
      className={cn(
        'flex h-full w-full flex-col border-r bg-card/50 overflow-hidden',
        dragOver && 'wails-drop-target-active'
      )}
      onDragOver={(e) => {
        if (
          !e.dataTransfer?.types.includes('Files') &&
          !e.dataTransfer?.types.includes(ARCSSH_REMOTE_DRAG_MIME)
        ) {
          return
        }
        e.preventDefault()
        setDragOver(true)
      }}
      onDragLeave={() => {
        setDragOver(false)
        setDropHoverDir(null)
      }}
      onDrop={(e) => void handlePaneDrop(e, currentDir)}
    >
      {/* Header */}
      <div className="flex h-8 shrink-0 items-center justify-between border-b bg-background/80 px-1.5">
        <div className="inline-flex h-6 items-center gap-2 rounded border border-primary/40 bg-card px-2.5 text-xs font-medium">
          <span>文件工作区</span>
          <button
            type="button"
            title="收起文件工作区"
            className="text-muted-foreground hover:text-foreground"
            onClick={() => (onClosePane ? onClosePane() : togglePane(sessionId, 'showFiles'))}
          >
            <X className="size-3" />
          </button>
        </div>

        {relayAction && (
          <Button
            size="xs"
            variant="secondary"
            disabled={relayAction.disabled || !selectedPath}
            className="h-6 px-2 text-[11px]"
            title="将当前选中文件或文件夹经 SFTP 直接传输到对端会话当前目录"
            onClick={() => {
              const target = findEntryByPath(selectedPath)
              if (target) relayAction.onRelay(target)
              else toast.info('请先在列表中选中要传输的文件或目录')
            }}
          >
            <Send className="size-3" />
            <span>{relayAction.label}</span>
          </Button>
        )}
      </div>

      {/* Toolbar */}
      <div className="flex flex-wrap items-center gap-0.5 border-b px-1.5 py-1">
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant="ghost"
              size="icon-xs"
              onClick={() => setViewMode((m) => (m === 'tree' ? 'list' : 'tree'))}
            >
              {viewMode === 'tree' ? <FolderTree /> : <List />}
            </Button>
          </TooltipTrigger>
          <TooltipContent>{viewMode === 'tree' ? '切换列表视图' : '切换树形视图'}</TooltipContent>
        </Tooltip>

        <Tooltip>
          <TooltipTrigger asChild>
            <Button variant="ghost" size="icon-xs" onClick={() => void loadDir(currentDir)}>
              <RefreshCw className={cn(loading && 'animate-spin')} />
            </Button>
          </TooltipTrigger>
          <TooltipContent>刷新目录</TooltipContent>
        </Tooltip>

        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant="ghost"
              size="icon-xs"
              onClick={() => void navigateTo(parentDir(currentDir))}
            >
              <CornerLeftUp />
            </Button>
          </TooltipTrigger>
          <TooltipContent>返回上级目录</TooltipContent>
        </Tooltip>

        <Tooltip>
          <TooltipTrigger asChild>
            <Button variant="ghost" size="icon-xs" onClick={() => void syncFromTerminalCwd()}>
              <Crosshair />
            </Button>
          </TooltipTrigger>
          <TooltipContent>同步终端当前路径</TooltipContent>
        </Tooltip>

        <Tooltip>
          <TooltipTrigger asChild>
            <Button variant="ghost" size="icon-xs" onClick={() => openPrompt('mkdir', null)}>
              <FolderPlus />
            </Button>
          </TooltipTrigger>
          <TooltipContent>新建文件夹</TooltipContent>
        </Tooltip>

        <Tooltip>
          <TooltipTrigger asChild>
            <Button variant="ghost" size="icon-xs" onClick={() => openPrompt('mkfile', null)}>
              <FilePlus />
            </Button>
          </TooltipTrigger>
          <TooltipContent>新建文件</TooltipContent>
        </Tooltip>

        <Tooltip>
          <TooltipTrigger asChild>
            <Button variant="ghost" size="icon-xs" onClick={() => void triggerUpload(currentDir)}>
              <Upload />
            </Button>
          </TooltipTrigger>
          <TooltipContent>上传文件到此目录（也支持系统拖拽）</TooltipContent>
        </Tooltip>

        <Tooltip>
          <TooltipTrigger asChild>
            <Button variant="ghost" size="icon-xs" onClick={() => void triggerDownload()}>
              <Download />
            </Button>
          </TooltipTrigger>
          <TooltipContent>下载选中文件</TooltipContent>
        </Tooltip>

        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant="ghost"
              size="icon-xs"
              className={cn(filterOpen && 'bg-primary/15 text-primary')}
              onClick={() => setFilterOpen((v) => !v)}
            >
              <Search />
            </Button>
          </TooltipTrigger>
          <TooltipContent>过滤文件名</TooltipContent>
        </Tooltip>

        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant="ghost"
              size="icon-xs"
              className={cn(showHidden && 'bg-primary/15 text-primary')}
              onClick={() => setShowHidden((v) => !v)}
            >
              {showHidden ? <Eye /> : <EyeOff />}
            </Button>
          </TooltipTrigger>
          <TooltipContent>{showHidden ? '隐藏点文件' : '显示隐藏文件'}</TooltipContent>
        </Tooltip>
      </div>

      {/* Breadcrumb / Editable Path */}
      <div
        className="flex items-center justify-between gap-1 border-b px-2 py-1 text-xs"
        onDoubleClick={() => {
          setPathInput(currentDir)
          setEditingPath(true)
        }}
      >
        {!editingPath ? (
          <>
            <div className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto whitespace-nowrap">
              <button
                type="button"
                className="rounded px-1 text-muted-foreground hover:bg-accent hover:text-foreground"
                onClick={() => void navigateTo('/')}
              >
                /
              </button>
              {pathSegments.map((seg) => (
                <span key={seg.path} className="inline-flex items-center gap-0.5">
                  <span className="text-muted-foreground/60">&gt;</span>
                  <button
                    type="button"
                    className="rounded px-1 text-foreground/85 hover:bg-accent hover:text-foreground"
                    onClick={() => void navigateTo(seg.path)}
                  >
                    {seg.name}
                  </button>
                </span>
              ))}
            </div>
            <button
              type="button"
              title="手动输入路径跳转"
              onClick={() => {
                setPathInput(currentDir)
                setEditingPath(true)
              }}
              className="shrink-0 rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <Pencil className="size-3" />
            </button>
          </>
        ) : (
          <Input
            value={pathInput}
            onChange={(e) => setPathInput(e.target.value)}
            autoFocus
            className="h-6 text-xs font-mono"
            onBlur={() => setEditingPath(false)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                setEditingPath(false)
                if (pathInput.trim()) void navigateTo(pathInput.trim())
              } else if (e.key === 'Escape') {
                setEditingPath(false)
              }
            }}
          />
        )}
      </div>

      {filterOpen && (
        <div className="border-b px-2 py-1">
          <Input
            value={filterText}
            onChange={(e) => setFilterText(e.target.value)}
            placeholder="输入文件名过滤..."
            className="h-6 text-xs"
          />
        </div>
      )}

      {/* File List / Tree */}
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <div className="flex-1 overflow-y-auto py-1">
            {viewMode === 'tree'
              ? flatTreeNodes.map((n) => renderEntryRow(n.entry, n.depth, n.expanded))
              : listEntries.map((entry) => renderEntryRow(entry))}
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent className="w-44">
          <ContextMenuItem onClick={() => void loadDir(currentDir)}>
            <RefreshCw />
            <span>刷新目录</span>
          </ContextMenuItem>
          <ContextMenuItem onClick={() => openPrompt('mkdir', null)}>
            <FolderPlus />
            <span>新建文件夹</span>
          </ContextMenuItem>
          <ContextMenuItem onClick={() => openPrompt('mkfile', null)}>
            <FilePlus />
            <span>新建文件</span>
          </ContextMenuItem>
          <ContextMenuItem onClick={() => void triggerUpload(currentDir)}>
            <Upload />
            <span>上传到此目录</span>
          </ContextMenuItem>
          <ContextMenuItem onClick={() => cdInTerminal(currentDir)}>
            <Terminal />
            <span>在终端中 cd 到此处</span>
          </ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>

      {/* Transfer Footer */}
      {activeTransfers.length > 0 && (
        <div className="border-t bg-background/85 p-2 space-y-1.5">
          {activeTransfers.map((tr) => {
            const pct = tr.bytesTotal > 0 ? Math.round((tr.bytesDone / tr.bytesTotal) * 100) : 100
            const rate = fmtRate(tr.bytesPerSec)
            return (
              <div key={tr.transferId} className="space-y-1">
                <div className="flex items-center justify-between gap-2 text-[11px] tabular-nums">
                  <span className="truncate text-foreground/90">
                    {tr.direction === 'relay' ? '⇄' : tr.direction === 'upload' ? '↑' : '↓'}{' '}
                    {tr.fileName}
                  </span>
                  <div className="flex shrink-0 items-center gap-2">
                    {rate && (
                      <span className="font-mono text-[10.5px] text-muted-foreground">{rate}</span>
                    )}
                    {tr.status === 'running' ? (
                      <button
                        type="button"
                        className="text-destructive hover:underline"
                        onClick={() => void backendApi.sftpCancelTransfer(tr.transferId)}
                      >
                        取消
                      </button>
                    ) : (
                      <span
                        title={tr.error || undefined}
                        className={cn(
                          tr.status === 'error'
                            ? 'text-destructive'
                            : 'text-emerald-600 dark:text-emerald-400'
                        )}
                      >
                        {tr.status === 'done'
                          ? '完成'
                          : tr.status === 'error'
                            ? tr.error || '失败'
                            : '已取消'}
                      </span>
                    )}
                  </div>
                </div>
                <Progress value={pct} className="h-1" />
              </div>
            )
          })}
        </div>
      )}

      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => void uploadBrowserFiles(e.target.files, uploadDirRef.current)}
      />

      <Dialog open={promptOpen} onOpenChange={setPromptOpen}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>
              {promptMode === 'mkdir'
                ? '新建文件夹'
                : promptMode === 'mkfile'
                  ? '新建文件'
                  : promptMode === 'rename'
                    ? '重命名'
                    : '修改权限'}
            </DialogTitle>
          </DialogHeader>
          <Input
            value={promptValue}
            onChange={(e) => setPromptValue(e.target.value)}
            autoFocus
            onKeyDown={(e) => {
              if (e.key === 'Enter') void submitPrompt()
            }}
          />
          <DialogFooter>
            <Button variant="outline" onClick={() => setPromptOpen(false)}>
              取消
            </Button>
            <Button onClick={() => void submitPrompt()}>确定</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AlertDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>删除远程文件</AlertDialogTitle>
            <AlertDialogDescription>
              确定永久删除「{deleteTarget?.path}」
              {deleteTarget?.isDir ? '及其全部子项' : ''}吗？
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={() => void executeDelete()}>
              删除
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={overwriteConfirm !== null}
        onOpenChange={(open) => {
          if (!open) setOverwriteConfirm(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>目标文件已存在</AlertDialogTitle>
            <AlertDialogDescription>
              目标路径「{overwriteConfirm?.dstPath}」已存在，是否覆盖写入？
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                const target = overwriteConfirm
                setOverwriteConfirm(null)
                if (!target) return
                void backendApi
                  .sftpRelayTransferOverwrite(
                    target.srcSessionId,
                    target.srcPath,
                    sessionId,
                    target.dstPath,
                    true
                  )
                  .then(() => toast.success(`已覆盖直传：${target.name}`))
                  .catch((err) => toast.error(err instanceof Error ? err.message : String(err)))
              }}
            >
              确认覆盖
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <FileEditModal
        open={editorOpen}
        sessionId={sessionId}
        remotePath={editorPath}
        onOpenChange={setEditorOpen}
        onSaved={() => void loadDir(currentDir)}
      />
    </div>
  )
}
