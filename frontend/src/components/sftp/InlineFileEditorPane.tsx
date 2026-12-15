import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { toast } from 'sonner'
import {
  Check,
  Crosshair,
  Download,
  Edit3,
  ExternalLink,
  GitCompareArrows,
  Lock,
  Maximize2,
  Minimize2,
  Minus,
  MoreHorizontal,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  ScrollText,
  Search,
  ShieldCheck,
  Undo2,
  WrapText,
  X
} from '@/components/icons'
import { backendApi, isWailsRuntime } from '@/api/backend'
import {
  type ConfigValidationResult,
  isValidatableOpsConfig,
  sftpExtApi
} from '@/components/sftp/sftpApi'
import { resolveCachedServerPath } from '@/components/sftp/sftpCache'
import { copyTextCrossPlatform, isMacOS, modKeyLabel } from '@/lib/platform'
import { focusTerminal } from '@/lib/terminalRegistry'
import { cn } from '@/lib/utils'
import { useHostsStore } from '@/stores/hostsStore'
import { type EditorTabItem, useUiStore } from '@/stores/uiStore'
import type { EditorTabSize } from '@/types/arcssh'
import {
  buildUnsavedLineDiff,
  CodeMirrorDocument,
  type CodeMirrorDocumentHandle,
  type CodeMirrorDocumentStatus,
  detectLanguageSpec,
  type DiffLineItem,
  type DocumentDiffSnapshot,
  type FileEncoding,
  formatEditorFileSize,
  isLikelyPreviewableTextFile,
  type LanguageSpec,
  LineDiffViewer,
  type LineEnding,
  normalizeFileEncoding
} from '@/components/sftp/CodeMirrorDocument'
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle
} from '@/components/ui/alert-dialog'
import { AppModal, ConfirmDialog } from '@/components/ui/app-dialog'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'

export {
  CodeMirrorDocument,
  detectLanguageSpec,
  formatEditorFileSize,
  isLikelyPreviewableTextFile,
  normalizeFileEncoding
}
export type {
  CodeMirrorDocumentHandle,
  CodeMirrorDocumentStatus,
  DocumentDiffSnapshot,
  FileEncoding,
  LanguageSpec,
  LineEnding
}

export const FOCUS_EDITOR_EVENT = 'arcssh:focus-editor'
const EMPTY_EDITOR_TABS: EditorTabItem[] = []

function triggerBrowserFileDownload(sessionId: string, remotePath: string, fileName: string) {
  const url = `/api/sftp/download?sessionId=${encodeURIComponent(sessionId)}&path=${encodeURIComponent(remotePath)}`
  const a = document.createElement('a')
  a.href = url
  a.download = fileName
  a.rel = 'noopener'
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
}

export interface InlineFileEditorPaneProps {
  sessionId: string
  shellId?: string
  maximized?: boolean
  headerPrefix?: React.ReactNode
}

const DEFAULT_DOC_STATUS: CodeMirrorDocumentStatus = {
  loading: true,
  saving: false,
  dirty: false,
  encoding: 'utf-8',
  lineEnding: 'LF',
  fileSize: 0,
  langLabel: '纯文本',
  readOnly: false,
  readOnlyReason: '',
  binaryGuard: false,
  loadError: '',
  editorReady: false,
  cursorLine: 1,
  cursorCol: 1,
  isLargeFile: false,
  canUndo: false,
  canRedo: false,
  viewerMode: 'edit',
  canSwitchToEdit: false,
  isLikelyLog: false
}

interface UnsavedDiffModalState {
  fileName: string
  remotePath: string
  snapshot: DocumentDiffSnapshot
}

export const InlineFileEditorPane = memo(function InlineFileEditorPane({
  sessionId,
  shellId,
  maximized = false,
  headerPrefix
}: InlineFileEditorPaneProps) {
  const editorState = useUiStore((s) => s.editorBySession[sessionId])
  const editorWordWrap = useHostsStore((s) => s.prefs.editorWordWrap)
  const editorTabSize = useHostsStore((s) => s.prefs.editorTabSize)
  const editorFontSize = useHostsStore((s) => s.prefs.editorFontSize)
  const defaultDownloadDir = useHostsStore((s) => s.prefs.defaultDownloadDir)

  const tabs = editorState?.tabs ?? EMPTY_EDITOR_TABS
  const activePath = editorState?.activePath ?? null
  const activeTab = useMemo(
    () => tabs.find((t) => t.remotePath === activePath) ?? tabs[0] ?? null,
    [tabs, activePath]
  )

  const paneRef = useRef<HTMLDivElement | null>(null)
  const [paneWidth, setPaneWidth] = useState<number>(0)
  const docRefs = useRef<Map<string, CodeMirrorDocumentHandle>>(new Map())
  const [pathCopied, setPathCopied] = useState(false)
  const pathCopiedTimerRef = useRef<number | null>(null)

  useEffect(() => {
    return () => {
      if (pathCopiedTimerRef.current !== null) {
        window.clearTimeout(pathCopiedTimerRef.current)
      }
    }
  }, [])

  useEffect(() => {
    const el = paneRef.current
    if (!el) return
    const update = () => {
      if (el.clientWidth > 0) setPaneWidth(el.clientWidth)
    }
    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  const [statusByPath, setStatusByPath] = useState<Record<string, CodeMirrorDocumentStatus>>({})
  const [confirmCloseTab, setConfirmCloseTab] = useState<EditorTabItem | null>(null)
  const [closingBusy, setClosingBusy] = useState(false)
  const [confirmRevertOpen, setConfirmRevertOpen] = useState(false)
  const [diffModal, setDiffModal] = useState<UnsavedDiffModalState | null>(null)
  const [diffOnlyChanges, setDiffOnlyChanges] = useState(true)
  const [validatingConfig, setValidatingConfig] = useState(false)
  const [validationFailure, setValidationFailure] = useState<{
    remotePath: string
    fileName: string
    result: ConfigValidationResult
  } | null>(null)
  const [rollingBack, setRollingBack] = useState(false)

  const modLabel = modKeyLabel()
  const mac = isMacOS()
  const saveKey = mac ? `${modLabel}S` : `${modLabel}+S`
  const findKey = mac ? `${modLabel}F` : `${modLabel}+F`
  const replaceKey = mac ? `${modLabel}R` : `${modLabel}+R`
  const gotoKey = mac ? `${modLabel}G` : `${modLabel}+G`
  const undoKey = mac ? `${modLabel}Z` : `${modLabel}+Z`
  const redoKey = mac ? `⇧${modLabel}Z` : `${modLabel}+Y`

  useEffect(() => {
    const onFocusEditor = (ev: Event) => {
      const detail = (ev as CustomEvent<{ sessionId?: string }>).detail
      if (detail?.sessionId && detail.sessionId !== sessionId) return
      const targetPath = useUiStore.getState().editorBySession[sessionId]?.activePath
      if (targetPath) requestAnimationFrame(() => docRefs.current.get(targetPath)?.focus())
    }
    window.addEventListener(FOCUS_EDITOR_EVENT, onFocusEditor)
    return () => window.removeEventListener(FOCUS_EDITOR_EVENT, onFocusEditor)
  }, [sessionId])

  useEffect(() => {
    if (!maximized) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      const activeEl = document.activeElement
      if (
        (activeEl && activeEl.closest('[data-editor-find-bar], [data-editor-goto-bar], .cm-search')) ||
        paneRef.current?.querySelector('[data-editor-find-bar], [data-editor-goto-bar]')
      ) {
        return
      }
      if (confirmCloseTab || document.querySelector('[role="dialog"], [role="alertdialog"]')) return
      e.preventDefault()
      e.stopPropagation()
      useUiStore.getState().setEditorMaximized(sessionId, false)
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [maximized, sessionId, confirmCloseTab])

  const handleDocStatus = useCallback(
    (remotePath: string, status: CodeMirrorDocumentStatus) => {
      setStatusByPath((prev) => {
        const cur = prev[remotePath]
        if (
          cur &&
          cur.loading === status.loading &&
          cur.saving === status.saving &&
          cur.dirty === status.dirty &&
          cur.encoding === status.encoding &&
          cur.lineEnding === status.lineEnding &&
          cur.fileSize === status.fileSize &&
          cur.langLabel === status.langLabel &&
          cur.readOnly === status.readOnly &&
          cur.readOnlyReason === status.readOnlyReason &&
          cur.binaryGuard === status.binaryGuard &&
          cur.loadError === status.loadError &&
          cur.editorReady === status.editorReady &&
          cur.cursorLine === status.cursorLine &&
          cur.cursorCol === status.cursorCol &&
          cur.isLargeFile === status.isLargeFile &&
          cur.canUndo === status.canUndo &&
          cur.canRedo === status.canRedo &&
          cur.viewerMode === status.viewerMode &&
          cur.canSwitchToEdit === status.canSwitchToEdit &&
          cur.followingTail === status.followingTail &&
          cur.byteProgressPct === status.byteProgressPct &&
          cur.isLikelyLog === status.isLikelyLog &&
          cur.lineCount === status.lineCount &&
          cur.startLine === status.startLine
        ) {
          return prev
        }
        return { ...prev, [remotePath]: status }
      })
      useUiStore.getState().setEditorTabMeta(sessionId, remotePath, {
        dirty: status.dirty,
        readOnly: status.readOnly
      })
    },
    [sessionId]
  )

  const finishCloseTab = useCallback(
    (tabItem: EditorTabItem) => {
      setConfirmCloseTab(null)
      docRefs.current.delete(tabItem.remotePath)
      setStatusByPath((prev) => {
        if (!(tabItem.remotePath in prev)) return prev
        const next = { ...prev }
        delete next[tabItem.remotePath]
        return next
      })
      const remainingBefore = useUiStore.getState().editorBySession[sessionId]?.tabs.length ?? 0
      useUiStore.getState().closeEditorTab(sessionId, tabItem.remotePath)
      if (remainingBefore <= 1 && shellId) {
        requestAnimationFrame(() => focusTerminal(shellId))
      }
    },
    [sessionId, shellId]
  )

  const requestCloseTab = useCallback(
    (tabItem: EditorTabItem) => {
      const handle = docRefs.current.get(tabItem.remotePath)
      if (handle?.isDirty() ?? tabItem.dirty) {
        useUiStore.getState().setActiveEditorTab(sessionId, tabItem.remotePath)
        setConfirmCloseTab(tabItem)
        return
      }
      finishCloseTab(tabItem)
    },
    [sessionId, finishCloseTab]
  )

  const handleSaveAndCloseTab = async () => {
    if (!confirmCloseTab) return
    const handle = docRefs.current.get(confirmCloseTab.remotePath)
    if (!handle) {
      finishCloseTab(confirmCloseTab)
      return
    }
    setClosingBusy(true)
    const ok = await handle.save()
    setClosingBusy(false)
    if (ok) finishCloseTab(confirmCloseTab)
    else setConfirmCloseTab(null)
  }

  const effectiveFontSize =
    typeof editorFontSize === 'number' && editorFontSize >= 11 && editorFontSize <= 20
      ? editorFontSize
      : 13

  const handleStepFontSize = (delta: number) => {
    const next = Math.max(11, Math.min(20, effectiveFontSize + delta))
    if (next === effectiveFontSize) return
    void useHostsStore.getState().updatePrefs({ editorFontSize: next })
    toast.info(`字号：${next}px`)
  }

  const handleDownloadActiveFile = async () => {
    if (!activeTab) return
    if (!isWailsRuntime()) {
      triggerBrowserFileDownload(sessionId, activeTab.remotePath, activeTab.fileName)
      toast.success(`已开始下载 ${activeTab.fileName}`)
      return
    }
    try {
      const serverPath = resolveCachedServerPath(sessionId, activeTab.remotePath)
      if (!defaultDownloadDir.trim()) {
        const saved = await backendApi.sftpDownloadDialog(sessionId, serverPath)
        if (saved) toast.success(`已开始下载 ${activeTab.fileName}`)
      } else {
        await backendApi.sftpDownloadPaths(sessionId, [serverPath], '')
        toast.success(`已开始下载 ${activeTab.fileName}`)
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    }
  }

  const computedUnsavedDiff = useMemo(() => {
    if (!diffModal) return null
    return buildUnsavedLineDiff(diffModal.snapshot.savedText, diffModal.snapshot.currentText)
  }, [diffModal])

  const filteredDiffLines = useMemo(() => {
    if (!computedUnsavedDiff) return []
    const all = computedUnsavedDiff.lines
    if (!diffOnlyChanges) return all
    const keep = new Uint8Array(all.length)
    for (let i = 0; i < all.length; i += 1) {
      if (all[i].type !== 'same') {
        for (let k = Math.max(0, i - 2); k <= Math.min(all.length - 1, i + 2); k += 1) keep[k] = 1
      }
    }
    const result: DiffLineItem[] = []
    let skipped = 0
    for (let i = 0; i < all.length; i += 1) {
      if (keep[i]) {
        if (skipped > 0) {
          result.push({ type: 'gap', hiddenCount: skipped })
          skipped = 0
        }
        result.push(all[i])
      } else {
        skipped += 1
      }
    }
    if (skipped > 0) result.push({ type: 'gap', hiddenCount: skipped })
    return result
  }, [computedUnsavedDiff, diffOnlyChanges])

  if (!activeTab) return null

  const activeStatus = statusByPath[activeTab.remotePath] ?? DEFAULT_DOC_STATUS
  const activeHandle = docRefs.current.get(activeTab.remotePath)
  const canValidateConfig = isValidatableOpsConfig(activeTab.remotePath)

  const handleValidateConfig = async () => {
    if (!activeTab || validatingConfig) return
    if (activeStatus.dirty && activeHandle) {
      const saved = await activeHandle.save()
      if (!saved) return
    }
    setValidatingConfig(true)
    try {
      const res = await sftpExtApi.sftpValidateRemoteConfig(
        sessionId,
        resolveCachedServerPath(sessionId, activeTab.remotePath)
      )
      if (!res.supported) {
        toast.info('当前文件类型暂不支持自动语法预检')
        return
      }
      if (res.passed) {
        toast.success(`${res.tool} 配置预检通过`)
      } else {
        setValidationFailure({
          remotePath: activeTab.remotePath,
          fileName: activeTab.fileName,
          result: res
        })
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setValidatingConfig(false)
    }
  }

  const handleRollbackFromBackup = async () => {
    if (!validationFailure || rollingBack) return
    setRollingBack(true)
    try {
      await sftpExtApi.sftpRestoreFromBackup(
        sessionId,
        resolveCachedServerPath(sessionId, validationFailure.remotePath)
      )
      toast.success(`已从 .bak 备份无损回滚 ${validationFailure.fileName}`)
      const targetHandle = docRefs.current.get(validationFailure.remotePath)
      setValidationFailure(null)
      targetHandle?.reload()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err))
    } finally {
      setRollingBack(false)
    }
  }

  const isCompactToolbar = paneWidth > 0 && paneWidth < (headerPrefix ? 780 : 680)
  const isCompactFooter = paneWidth > 0 && paneWidth < 560
  const lastSlashIdx = activeTab.remotePath.lastIndexOf('/')
  const pathDirPart = lastSlashIdx >= 0 ? activeTab.remotePath.slice(0, lastSlashIdx + 1) : ''
  const pathBasePart = lastSlashIdx >= 0 ? activeTab.remotePath.slice(lastSlashIdx + 1) : activeTab.remotePath

  const saveDisabled =
    activeStatus.loading ||
    activeStatus.saving ||
    activeStatus.binaryGuard ||
    Boolean(activeStatus.loadError) ||
    !activeStatus.dirty ||
    activeStatus.readOnly
  const undoDisabled = !activeStatus.editorReady || activeStatus.readOnly || !activeStatus.canUndo
  const redoDisabled = !activeStatus.editorReady || activeStatus.readOnly || !activeStatus.canRedo
  const revertDisabled =
    !activeStatus.editorReady || activeStatus.readOnly || !activeStatus.dirty || activeStatus.saving
  const diffDisabled = !activeStatus.editorReady || !activeStatus.dirty
  const openDiffModal = () => {
    const snapshot = docRefs.current.get(activeTab.remotePath)?.getDiffData()
    if (snapshot) {
      setDiffModal({ fileName: activeTab.fileName, remotePath: activeTab.remotePath, snapshot })
    }
  }
  const isLargeViewerMode = activeStatus.viewerMode === 'large'
  const canSwitchToLargeMode =
    !isLargeViewerMode &&
    !activeStatus.dirty &&
    !activeStatus.loading &&
    !activeStatus.binaryGuard &&
    !activeStatus.loadError

  const openInModalAction = () => {
    if (activeStatus.dirty) {
      toast.info('请先保存修改后再在弹窗中打开')
      return
    }
    useUiStore
      .getState()
      .openFileEditorInModal(sessionId, activeTab.remotePath, activeTab.fileName, activeTab.viewerMode)
  }

  const toolbarGroups: Array<
    Array<{
      key: string
      label: string
      tip: string
      icon: React.ReactNode
      disabled?: boolean
      pressed?: boolean
      className?: string
      onClick: (e: React.MouseEvent<HTMLButtonElement>) => void
    }>
  > = [
    ...(isLargeViewerMode
      ? []
      : [
          [
            {
              key: 'save',
              label: '保存',
              tip: `保存 (${saveKey})`,
              icon: <Save className="size-3.5" />,
              disabled: saveDisabled,
              className: activeStatus.dirty && !activeStatus.readOnly ? 'text-foreground' : undefined,
              onClick: () => void activeHandle?.save()
            },
            {
              key: 'undo',
              label: '撤销',
              tip: `撤销 (${undoKey})`,
              icon: <Undo2 className="size-3.5" />,
              disabled: undoDisabled,
              onClick: () => activeHandle?.undo()
            },
            {
              key: 'redo',
              label: '重做',
              tip: `重做 (${redoKey})`,
              icon: <Undo2 className="size-3.5 scale-x-[-1]" />,
              disabled: redoDisabled,
              onClick: () => activeHandle?.redo()
            },
            {
              key: 'revert',
              label: '复原',
              tip: '复原未保存改动',
              icon: <RotateCcw className="size-3.5" />,
              disabled: revertDisabled,
              onClick: () => setConfirmRevertOpen(true)
            },
            {
              key: 'diff',
              label: '对比改动',
              tip: '对比未保存改动',
              icon: <GitCompareArrows className="size-3.5" />,
              disabled: diffDisabled,
              className: activeStatus.dirty ? 'text-foreground' : undefined,
              onClick: openDiffModal
            },
            ...(canValidateConfig
              ? [
                  {
                    key: 'validate-cfg',
                    label: '预检配置',
                    tip: '执行远端语法预检（失败可一键从 .bak 回滚）',
                    icon: <ShieldCheck className={cn('size-3.5', validatingConfig && 'animate-pulse')} />,
                    disabled: activeStatus.loading || activeStatus.saving || validatingConfig,
                    className: 'text-success',
                    onClick: () => void handleValidateConfig()
                  }
                ]
              : [])
          ]
        ]),
    [
      {
        key: 'search',
        label: '查找',
        tip: `查找 (${findKey})`,
        icon: <Search className="size-3.5" />,
        disabled: !activeStatus.editorReady,
        onClick: () => activeHandle?.openSearch()
      },
      ...(!isLargeViewerMode && !activeStatus.readOnly
        ? [
            {
              key: 'replace',
              label: '替换',
              tip: `替换 (${replaceKey})`,
              icon: <Edit3 className="size-3.5" />,
              disabled: !activeStatus.editorReady,
              onClick: () => activeHandle?.openReplace?.()
            }
          ]
        : []),
      {
        key: 'goto',
        label: '跳行',
        tip: `跳行 (${gotoKey})`,
        icon: <Crosshair className="size-3.5" />,
        disabled: !activeStatus.editorReady,
        onClick: () => activeHandle?.openGotoLine?.()
      },
      ...(!isLargeViewerMode
        ? [
            {
              key: 'wrap',
              label: '自动换行',
              tip: editorWordWrap ? '自动换行：已开启' : '自动换行：已关闭',
              icon: <WrapText className="size-3.5" />,
              pressed: editorWordWrap,
              onClick: () => void useHostsStore.getState().updatePrefs({ editorWordWrap: !editorWordWrap })
            }
          ]
        : []),
      {
        key: 'font-down',
        label: '缩小字号',
        tip: `缩小字号 (${effectiveFontSize}px)`,
        icon: <Minus className="size-3.5" />,
        disabled: effectiveFontSize <= 11,
        onClick: () => handleStepFontSize(-1)
      },
      {
        key: 'font-up',
        label: '放大字号',
        tip: `放大字号 (${effectiveFontSize}px)`,
        icon: <Plus className="size-3.5" />,
        disabled: effectiveFontSize >= 20,
        onClick: () => handleStepFontSize(1)
      }
    ],
    [
      ...(isLargeViewerMode && activeStatus.canSwitchToEdit
        ? [
            {
              key: 'switch-edit',
              label: '切换可编辑',
              tip: '文件在编辑上限内，切换可编辑模式',
              icon: <Edit3 className="size-3.5 text-brand" />,
              onClick: () => activeHandle?.switchViewerMode?.('edit')
            }
          ]
        : canSwitchToLargeMode
          ? [
              {
                key: 'switch-large',
                label: '极速阅读模式',
                tip: '切到极速只读阅读模式（流式分段 + 追尾）',
                icon: <ScrollText className="size-3.5" />,
                onClick: () => activeHandle?.switchViewerMode?.('large')
              }
            ]
          : []),
      {
        key: 'download',
        label: '下载文件',
        tip: '下载文件',
        icon: <Download className="size-3.5" />,
        disabled: activeStatus.loading,
        onClick: () => void handleDownloadActiveFile()
      },
      {
        key: 'reload',
        label: '重新加载',
        tip: '重新加载',
        icon: <RefreshCw className={cn('size-3.5', activeStatus.loading && 'animate-spin')} />,
        disabled: activeStatus.loading || activeStatus.saving,
        onClick: () => activeHandle?.reload()
      },
      {
        key: 'modal',
        label: '在弹窗中打开',
        tip: '在弹窗中打开',
        icon: <ExternalLink className="size-3.5" />,
        onClick: openInModalAction
      },
      {
        key: 'max',
        label: maximized ? '还原分栏' : '放大铺满',
        tip: maximized ? '还原分栏 (Esc)' : '放大铺满',
        icon: maximized ? <Minimize2 className="size-3.5" /> : <Maximize2 className="size-3.5" />,
        pressed: maximized,
        onClick: (e) => {
          e.currentTarget.blur()
          useUiStore.getState().toggleEditorMaximized(sessionId)
        }
      },
      {
        key: 'close',
        label: '收起编辑器',
        tip: '收起编辑器',
        icon: <X className="size-3" />,
        onClick: () => {
          useUiStore.getState().setEditorPanelOpen(sessionId, false)
          if (shellId) requestAnimationFrame(() => focusTerminal(shellId))
        }
      }
    ]
  ]

  return (
    <div
      ref={paneRef}
      data-inline-editor-session={sessionId}
      className="flex h-full min-h-0 w-full flex-col overflow-hidden bg-terminal"
    >
      <div className="flex h-8 shrink-0 items-center justify-between border-b border-line-subtle bg-surface-1 select-none">
        <div className="flex h-full min-w-0 flex-1 items-center overflow-visible">
          {headerPrefix && (
            <div className="flex h-full shrink-0 items-center border-r border-line-subtle px-2">
              {headerPrefix}
            </div>
          )}

          <div
            role="tablist"
            className="no-scrollbar flex h-full min-w-0 flex-1 items-center overflow-x-auto overflow-y-visible"
          >
            {tabs.map((tabItem) => {
              const isActive = tabItem.remotePath === activeTab.remotePath
              return (
                <div
                  key={tabItem.remotePath}
                  role="tab"
                  aria-selected={isActive}
                  title={tabItem.remotePath}
                  onClick={() => useUiStore.getState().setActiveEditorTab(sessionId, tabItem.remotePath)}
                  onDoubleClick={() => useUiStore.getState().pinEditorTab(sessionId, tabItem.remotePath)}
                  onMouseDown={(e) => {
                    if (e.button === 1) {
                      e.preventDefault()
                      requestCloseTab(tabItem)
                    }
                  }}
                  className={cn(
                    'group relative flex h-full max-w-[210px] shrink-0 cursor-pointer items-center gap-1.5 border-r border-line-subtle px-3 text-base transition-[background-color,color] duration-150',
                    isActive
                      ? 'bg-terminal font-medium text-foreground after:pointer-events-none after:absolute after:inset-x-0 after:-bottom-px after:z-10 after:h-px after:bg-terminal'
                      : cn(
                          'hover:bg-hover/70 hover:text-foreground',
                          tabItem.dirty ? 'text-foreground/90' : 'text-muted-foreground'
                        )
                  )}
                >
                  {tabItem.viewerMode === 'large' || (isActive && isLargeViewerMode) ? (
                    <ScrollText className="size-3 shrink-0 text-info" aria-label="极速阅读模式" />
                  ) : tabItem.readOnly ? (
                    <Lock className="size-3 shrink-0 text-warning" aria-label="只读" />
                  ) : null}
                  <span className={cn('min-w-0 truncate', tabItem.preview && 'pr-0.5 italic')}>
                    {tabItem.fileName}
                  </span>
                  <button
                    type="button"
                    aria-label={`关闭 ${tabItem.fileName}`}
                    onClick={(e) => {
                      e.stopPropagation()
                      requestCloseTab(tabItem)
                    }}
                    className="relative inline-flex size-4 shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-hover hover:text-foreground"
                  >
                    {tabItem.dirty && (
                      <span
                        aria-hidden="true"
                        className="size-[7px] rounded-full bg-warning ring-2 ring-warning/18 group-hover:hidden"
                      />
                    )}
                    <X
                      className={cn(
                        'size-3',
                        tabItem.dirty
                          ? 'hidden group-hover:block'
                          : isActive
                            ? 'opacity-70 group-hover:opacity-100'
                            : 'opacity-0 group-hover:opacity-100'
                      )}
                    />
                  </button>
                </div>
              )
            })}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-0.5 border-l border-line-subtle px-1.5">
          {isCompactToolbar ? (
            <>
              {!isLargeViewerMode && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <span className="inline-flex">
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        aria-label="保存"
                        disabled={saveDisabled}
                        className={activeStatus.dirty && !activeStatus.readOnly ? 'text-foreground' : undefined}
                        onClick={() => void activeHandle?.save()}
                      >
                        <Save className="size-3.5" />
                      </Button>
                    </span>
                  </TooltipTrigger>
                  <TooltipContent>{`保存 (${saveKey})`}</TooltipContent>
                </Tooltip>
              )}

              <Tooltip>
                <TooltipTrigger asChild>
                  <span className="inline-flex">
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      aria-label="查找"
                      disabled={!activeStatus.editorReady}
                      onClick={() => activeHandle?.openSearch()}
                    >
                      <Search className="size-3.5" />
                    </Button>
                  </span>
                </TooltipTrigger>
                <TooltipContent>{`查找 (${findKey})`}</TooltipContent>
              </Tooltip>

              <DropdownMenu openOnHover>
                <DropdownMenuTrigger asChild>
                  <Button variant="ghost" size="icon-xs" aria-label="更多操作">
                    <MoreHorizontal className="size-3.5" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-52">
                  {!isLargeViewerMode && !activeStatus.readOnly && (
                    <DropdownMenuItem
                      disabled={!activeStatus.editorReady}
                      onClick={() => activeHandle?.openReplace?.()}
                    >
                      <Edit3 />
                      <span className="flex-1">替换</span>
                      <span className="font-mono text-xs text-subtle-foreground">{replaceKey}</span>
                    </DropdownMenuItem>
                  )}
                  <DropdownMenuItem
                    disabled={!activeStatus.editorReady}
                    onClick={() => activeHandle?.openGotoLine?.()}
                  >
                    <Crosshair />
                    <span className="flex-1">跳行</span>
                    <span className="font-mono text-xs text-subtle-foreground">{gotoKey}</span>
                  </DropdownMenuItem>
                  {!isLargeViewerMode && (
                    <>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem disabled={undoDisabled} onClick={() => activeHandle?.undo()}>
                        <Undo2 />
                        <span className="flex-1">撤销</span>
                        <span className="font-mono text-xs text-subtle-foreground">{undoKey}</span>
                      </DropdownMenuItem>
                      <DropdownMenuItem disabled={redoDisabled} onClick={() => activeHandle?.redo()}>
                        <Undo2 className="scale-x-[-1]" />
                        <span className="flex-1">重做</span>
                        <span className="font-mono text-xs text-subtle-foreground">{redoKey}</span>
                      </DropdownMenuItem>
                      <DropdownMenuItem disabled={diffDisabled} onClick={openDiffModal}>
                        <GitCompareArrows />
                        <span>对比未保存改动</span>
                      </DropdownMenuItem>
                      <DropdownMenuItem disabled={revertDisabled} onClick={() => setConfirmRevertOpen(true)}>
                        <RotateCcw />
                        <span>复原未保存改动</span>
                      </DropdownMenuItem>
                      {canValidateConfig && (
                        <DropdownMenuItem
                          disabled={activeStatus.loading || activeStatus.saving || validatingConfig}
                          onClick={() => void handleValidateConfig()}
                        >
                          <ShieldCheck className="text-success" />
                          <span>远端配置预检</span>
                        </DropdownMenuItem>
                      )}
                    </>
                  )}
                  <DropdownMenuSeparator />
                  {!isLargeViewerMode && (
                    <DropdownMenuItem
                      onClick={() =>
                        void useHostsStore.getState().updatePrefs({ editorWordWrap: !editorWordWrap })
                      }
                    >
                      <WrapText />
                      <span className="flex-1">自动换行</span>
                      <Check className={cn('size-3.5', editorWordWrap ? 'text-foreground' : 'opacity-0')} />
                    </DropdownMenuItem>
                  )}
                  <DropdownMenuItem
                    disabled={effectiveFontSize <= 11}
                    onClick={() => handleStepFontSize(-1)}
                  >
                    <Minus />
                    <span>缩小字号 ({effectiveFontSize}px)</span>
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    disabled={effectiveFontSize >= 20}
                    onClick={() => handleStepFontSize(1)}
                  >
                    <Plus />
                    <span>放大字号 ({effectiveFontSize}px)</span>
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  {isLargeViewerMode && activeStatus.canSwitchToEdit && (
                    <DropdownMenuItem onClick={() => activeHandle?.switchViewerMode?.('edit')}>
                      <Edit3 className="text-brand" />
                      <span>切换可编辑</span>
                    </DropdownMenuItem>
                  )}
                  {canSwitchToLargeMode && (
                    <DropdownMenuItem onClick={() => activeHandle?.switchViewerMode?.('large')}>
                      <ScrollText />
                      <span>极速阅读模式</span>
                    </DropdownMenuItem>
                  )}
                  <DropdownMenuItem
                    disabled={activeStatus.loading}
                    onClick={() => void handleDownloadActiveFile()}
                  >
                    <Download />
                    <span>下载文件</span>
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    disabled={activeStatus.loading || activeStatus.saving}
                    onClick={() => activeHandle?.reload()}
                  >
                    <RefreshCw />
                    <span>重新加载</span>
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={openInModalAction}>
                    <ExternalLink />
                    <span>在弹窗中打开</span>
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>

              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label={maximized ? '还原分栏' : '放大铺满'}
                    aria-pressed={maximized}
                    onClick={(e) => {
                      e.currentTarget.blur()
                      useUiStore.getState().toggleEditorMaximized(sessionId)
                    }}
                  >
                    {maximized ? (
                      <Minimize2 className="size-3.5" />
                    ) : (
                      <Maximize2 className="size-3.5" />
                    )}
                  </Button>
                </TooltipTrigger>
                <TooltipContent>{maximized ? '还原分栏 (Esc)' : '放大铺满'}</TooltipContent>
              </Tooltip>

              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label="收起编辑器"
                    onClick={() => {
                      useUiStore.getState().setEditorPanelOpen(sessionId, false)
                      if (shellId) requestAnimationFrame(() => focusTerminal(shellId))
                    }}
                  >
                    <X className="size-3" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>收起编辑器</TooltipContent>
              </Tooltip>
            </>
          ) : (
            toolbarGroups.map((group, gIdx) => (
              <React.Fragment key={gIdx}>
                {gIdx > 0 && <div className="mx-0.5 h-3.5 w-px bg-line-subtle" aria-hidden="true" />}
                {group.map((btn) => (
                  <Tooltip key={btn.key}>
                    <TooltipTrigger asChild>
                      <span className="inline-flex">
                        <Button
                          variant="ghost"
                          size="icon-xs"
                          aria-label={btn.label}
                          aria-pressed={btn.pressed}
                          disabled={btn.disabled}
                          className={btn.className}
                          onClick={btn.onClick}
                        >
                          {btn.icon}
                        </Button>
                      </span>
                    </TooltipTrigger>
                    <TooltipContent>{btn.tip}</TooltipContent>
                  </Tooltip>
                ))}
              </React.Fragment>
            ))
          )}
        </div>
      </div>

      <div className="relative min-h-0 flex-1 overflow-hidden">
        {tabs.map((tabItem) => (
          <CodeMirrorDocument
            key={tabItem.remotePath}
            ref={(instance) => {
              if (instance) docRefs.current.set(tabItem.remotePath, instance)
              else docRefs.current.delete(tabItem.remotePath)
            }}
            sessionId={sessionId}
            remotePath={tabItem.remotePath}
            fileName={tabItem.fileName}
            active={tabItem.remotePath === activeTab.remotePath}
            viewerMode={tabItem.viewerMode}
            onViewerModeChange={(next) =>
              useUiStore.getState().setEditorTabViewerMode(sessionId, tabItem.remotePath, next)
            }
            onStatusChange={(st) => handleDocStatus(tabItem.remotePath, st)}
            onRequestClose={() => requestCloseTab(tabItem)}
            onCancelBinary={() => finishCloseTab(tabItem)}
          />
        ))}
      </div>

      <div className="flex h-7 shrink-0 items-center justify-between gap-3 overflow-hidden border-t border-line-subtle bg-surface-1 px-2.5 text-xs text-muted-foreground select-none">
        <div className="flex min-w-0 flex-1 items-center overflow-hidden">
          <button
            type="button"
            title={`点击复制路径：${activeTab.remotePath}`}
            onClick={() => {
              void copyTextCrossPlatform(activeTab.remotePath).then((ok) => {
                if (!ok) return
                setPathCopied(true)
                if (pathCopiedTimerRef.current !== null) {
                  window.clearTimeout(pathCopiedTimerRef.current)
                }
                pathCopiedTimerRef.current = window.setTimeout(() => {
                  pathCopiedTimerRef.current = null
                  setPathCopied(false)
                }, 1100)
                toast.success('已复制远端路径')
              })
            }}
            className="inline-flex h-5 min-w-0 max-w-full items-center gap-1 rounded px-1.5 text-left font-mono text-xs transition-colors hover:bg-hover"
          >
            {pathCopied && <Check className="size-3 shrink-0 text-success" />}
            {pathDirPart && (
              <span className="min-w-0 truncate text-subtle-foreground">{pathDirPart}</span>
            )}
            <span className="shrink-0 font-medium text-foreground/85">{pathBasePart}</span>
          </button>
        </div>

        <div className="flex shrink-0 items-center gap-2 whitespace-nowrap tabular-nums">
          {isLargeViewerMode ? (
            <>
              <span className="shrink-0 whitespace-nowrap font-mono text-muted-foreground">
                行 {activeStatus.cursorLine}
                {typeof activeStatus.byteProgressPct === 'number'
                  ? ` · ${activeStatus.byteProgressPct.toFixed(1)}%`
                  : ''}
              </span>

              {!isCompactFooter && (
                <>
                  <span className="h-2.5 w-px shrink-0 bg-line-subtle" aria-hidden="true" />
                  <span className="shrink-0 whitespace-nowrap text-subtle-foreground">
                    {activeStatus.isLikelyLog ? `${activeStatus.langLabel} · 大日志` : activeStatus.langLabel}
                  </span>
                  {activeStatus.fileSize > 0 && (
                    <span className="hidden shrink-0 whitespace-nowrap font-mono text-subtle-foreground sm:inline">
                      {formatEditorFileSize(activeStatus.fileSize)}
                    </span>
                  )}
                </>
              )}

              <span className="h-2.5 w-px shrink-0 bg-line-subtle" aria-hidden="true" />

              <span className="shrink-0 whitespace-nowrap font-medium text-info">极速只读</span>
            </>
          ) : (
            <>
              <span className="shrink-0 whitespace-nowrap font-mono text-muted-foreground">
                {activeStatus.cursorLine}:{activeStatus.cursorCol}
              </span>

              <span className="h-2.5 w-px shrink-0 bg-line-subtle" aria-hidden="true" />

              <Select
                value={activeStatus.encoding}
                onValueChange={(val) => activeHandle?.changeEncoding(normalizeFileEncoding(val))}
                disabled={activeStatus.loading || activeStatus.saving}
              >
                <SelectTrigger
                  size="xs"
                  className="h-5 w-auto shrink-0 gap-1 border-0 bg-transparent px-1 font-mono text-xs whitespace-nowrap text-muted-foreground hover:bg-hover hover:text-foreground focus-visible:ring-1"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="utf-8">UTF-8</SelectItem>
                  <SelectItem value="gbk">GBK</SelectItem>
                </SelectContent>
              </Select>

              {!isCompactFooter && (
                <>
                  <button
                    type="button"
                    disabled={activeStatus.loading || activeStatus.saving || activeStatus.readOnly}
                    title={`切换换行符 (${activeStatus.lineEnding})`}
                    onClick={() => activeHandle?.toggleLineEnding()}
                    className="h-5 shrink-0 whitespace-nowrap rounded px-1.5 font-mono transition-colors hover:bg-hover hover:text-foreground disabled:opacity-50"
                  >
                    {activeStatus.lineEnding}
                  </button>

                  <button
                    type="button"
                    title="切换缩进宽度"
                    onClick={() => {
                      const next: EditorTabSize = editorTabSize === 2 ? 4 : editorTabSize === 4 ? 8 : 2
                      void useHostsStore.getState().updatePrefs({ editorTabSize: next })
                    }}
                    className="h-5 shrink-0 whitespace-nowrap rounded px-1.5 font-mono transition-colors hover:bg-hover hover:text-foreground"
                  >
                    {editorTabSize || 2} 空格
                  </button>

                  <span className="h-2.5 w-px shrink-0 bg-line-subtle" aria-hidden="true" />

                  <span className="shrink-0 whitespace-nowrap text-subtle-foreground">
                    {activeStatus.langLabel}
                  </span>

                  {activeStatus.fileSize > 0 && (
                    <span className="hidden shrink-0 whitespace-nowrap font-mono text-subtle-foreground sm:inline">
                      {formatEditorFileSize(activeStatus.fileSize)}
                    </span>
                  )}
                </>
              )}

              <span className="h-2.5 w-px shrink-0 bg-line-subtle" aria-hidden="true" />

              <span
                className={cn(
                  'shrink-0 whitespace-nowrap font-medium',
                  activeStatus.readOnly ? 'text-warning' : 'text-subtle-foreground'
                )}
              >
                {activeStatus.readOnly ? '只读' : '可写'}
              </span>
            </>
          )}
        </div>
      </div>

      <ConfirmDialog
        open={confirmRevertOpen}
        onOpenChange={setConfirmRevertOpen}
        tone="warning"
        title={`复原「${activeTab.fileName}」？`}
        description="未保存修改将撤销并恢复为上次保存内容。"
        confirmText="确认复原"
        onConfirm={() => {
          setConfirmRevertOpen(false)
          activeHandle?.revert()
        }}
      />

      <AppModal
        open={validationFailure !== null}
        onOpenChange={(open) => {
          if (!open) setValidationFailure(null)
        }}
        tone="danger"
        title={
          validationFailure
            ? `${validationFailure.result.tool} 语法预检未通过 · ${validationFailure.fileName}`
            : '配置预检失败'
        }
        icon={<ShieldCheck className="size-4" />}
        size="lg"
        footerRight={
          <>
            <Button variant="secondary" size="lg" onClick={() => setValidationFailure(null)}>
              留待手动修正
            </Button>
            <Button
              variant="destructive"
              size="lg"
              disabled={rollingBack}
              onClick={() => void handleRollbackFromBackup()}
            >
              <RotateCcw className="size-3.5" />
              <span>{rollingBack ? '回滚中...' : '一键从 .bak 回滚'}</span>
            </Button>
          </>
        }
      >
        {validationFailure && (
          <div className="space-y-2.5 text-xs">
            <div className="rounded-md bg-surface-2 px-3 py-2 font-mono text-muted-foreground">
              $ {validationFailure.result.command}（退出码 {validationFailure.result.exitCode}）
            </div>
            <pre className="max-h-72 overflow-auto rounded-lg border border-line-subtle bg-terminal p-3 font-mono text-xs leading-5 whitespace-pre-wrap text-danger">
              {validationFailure.result.stderr || validationFailure.result.stdout || '校验返回非零退出码'}
            </pre>
          </div>
        )}
      </AppModal>

      <AppModal
        open={diffModal !== null}
        onOpenChange={(open) => {
          if (!open) setDiffModal(null)
        }}
        title={diffModal ? `改动对比 · ${diffModal.fileName}` : '改动对比'}
        description={
          diffModal ? (
            <div className="flex min-w-0 items-center gap-2 font-mono text-xs tabular-nums">
              <span
                title={diffModal.remotePath}
                className="min-w-0 flex-1 truncate text-muted-foreground"
              >
                {diffModal.remotePath}
              </span>
              {computedUnsavedDiff && (
                <>
                  <span className="shrink-0 whitespace-nowrap rounded-sm bg-[var(--status-success-bg)] px-1.5 py-0.5 font-medium text-success">
                    +{computedUnsavedDiff.added}
                  </span>
                  <span className="shrink-0 whitespace-nowrap rounded-sm bg-[var(--status-danger-bg)] px-1.5 py-0.5 font-medium text-danger">
                    -{computedUnsavedDiff.removed}
                  </span>
                </>
              )}
              {diffModal.snapshot.savedLineEnding !== diffModal.snapshot.currentLineEnding && (
                <span className="shrink-0 whitespace-nowrap rounded-sm bg-[var(--status-warning-bg)] px-1.5 py-0.5 font-medium text-warning">
                  {diffModal.snapshot.savedLineEnding} → {diffModal.snapshot.currentLineEnding}
                </span>
              )}
            </div>
          ) : undefined
        }
        icon={<GitCompareArrows className="size-4" />}
        size="lg"
        height="lg"
        bodyScrollable={false}
        bodyPadding="none"
        bodyClassName="flex flex-col p-4"
        footerLeft={
          <Button variant="ghost" size="sm" onClick={() => setDiffOnlyChanges((v) => !v)}>
            {diffOnlyChanges ? '显示全文' : '仅看变更行'}
          </Button>
        }
        footerRight={
          <>
            <Button variant="secondary" size="lg" onClick={() => setDiffModal(null)}>
              关闭
            </Button>
            <Button
              size="lg"
              disabled={activeStatus.saving || activeStatus.readOnly}
              onClick={async () => {
                const ok = await activeHandle?.save()
                if (ok) setDiffModal(null)
              }}
            >
              <Save className="size-4" />
              <span>{activeStatus.saving ? '保存中...' : '保存修改'}</span>
            </Button>
          </>
        }
      >
        <div className="min-h-0 flex-1 overflow-auto rounded-lg border border-line-subtle bg-terminal font-mono text-xs leading-5 tabular-nums">
          {computedUnsavedDiff &&
          computedUnsavedDiff.added === 0 &&
          computedUnsavedDiff.removed === 0 ? (
            <div className="flex h-full items-center justify-center px-4 text-center text-sm text-muted-foreground">
              {diffModal && diffModal.snapshot.savedLineEnding !== diffModal.snapshot.currentLineEnding
                ? `仅换行符变更 (${diffModal.snapshot.savedLineEnding} → ${diffModal.snapshot.currentLineEnding})`
                : '与上次保存一致'}
            </div>
          ) : (
            <LineDiffViewer lines={filteredDiffLines} dualLineCols />
          )}
        </div>
      </AppModal>

      <AlertDialog
        open={confirmCloseTab !== null}
        onOpenChange={(open) => !open && setConfirmCloseTab(null)}
      >
        <AlertDialogContent className="flex flex-col gap-0 overflow-hidden border border-line bg-surface-3 p-0 shadow-[var(--shadow-dialog)] sm:max-w-[420px]">
          <AlertDialogHeader className="border-b border-line-subtle px-4 py-3">
            <AlertDialogTitle className="w-full break-all text-md font-semibold">
              保存「{confirmCloseTab?.fileName}」的修改？
            </AlertDialogTitle>
            <AlertDialogDescription className="sr-only">
              关闭前是否保存「{confirmCloseTab?.fileName}」的改动？
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter className="px-4 py-2.5">
            <Button
              variant="secondary"
              size="lg"
              disabled={closingBusy}
              onClick={() => {
                const target = confirmCloseTab
                setConfirmCloseTab(null)
                if (target) requestAnimationFrame(() => docRefs.current.get(target.remotePath)?.focus())
              }}
            >
              继续编辑
            </Button>
            <Button
              variant="destructive-outline"
              size="lg"
              disabled={closingBusy}
              onClick={() => {
                if (confirmCloseTab) finishCloseTab(confirmCloseTab)
              }}
            >
              放弃修改
            </Button>
            <Button size="lg" disabled={closingBusy} onClick={() => void handleSaveAndCloseTab()}>
              {closingBusy ? '保存中...' : '保存并关闭'}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
})

export default InlineFileEditorPane
